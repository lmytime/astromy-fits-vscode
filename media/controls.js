/**
 * Shared UI controls for the FITS previewer.
 *
 * A native `<select>` renders its option list through the operating system, so no amount of CSS
 * reaches it: the closed control can be themed but the open menu arrives in the platform's own
 * font and colours, which looks nothing like the rest of the editor. This file provides a
 * listbox built from ordinary elements instead, so the menu is ours to style.
 *
 * The returned element keeps the parts of the `<select>` API this app relies on -- a `value`
 * property, a `disabled` property, and a `change` event -- so call sites read the same as before.
 */
(function () {
    const OPEN_MENUS = new Set();

    /**
     * @param {Array<[string, string]>} options Pairs of [value, label].
     * @param {{className?: string, ariaLabel?: string, value?: string}} settings
     */
    function createFitsSelect(options, settings = {}) {
        const host = document.createElement('div');
        host.className = `app-select ${settings.className || ''}`.trim();
        host.setAttribute('role', 'combobox');
        host.setAttribute('aria-haspopup', 'listbox');
        host.setAttribute('aria-expanded', 'false');
        host.setAttribute('tabindex', '0');
        if (settings.ariaLabel) {
            host.setAttribute('aria-label', settings.ariaLabel);
            host.setAttribute('title', settings.ariaLabel);
        }

        const label = document.createElement('span');
        label.className = 'app-select-label';
        const chevron = document.createElement('span');
        chevron.className = 'app-select-chevron';
        chevron.setAttribute('aria-hidden', 'true');
        host.append(label, chevron);

        // The menu lives at the end of the document rather than inside the control: the toolbars
        // sit inside panes that clip their overflow, and an in-place menu would be cut off.
        const menu = document.createElement('div');
        menu.className = 'app-select-menu hidden';
        menu.setAttribute('role', 'listbox');
        // Pressing inside the menu must not move focus. Without this the host blurs, the blur
        // handler closes and detaches the menu, and the browser never delivers the click to the
        // option -- so the selection is silently dropped and the user has to click twice.
        menu.addEventListener('mousedown', (event) => event.preventDefault?.());
        if (settings.ariaLabel) {
            menu.setAttribute('aria-label', settings.ariaLabel);
        }

        const entries = options.map(([value, text]) => {
            const item = document.createElement('div');
            item.className = 'app-select-option';
            item.setAttribute('role', 'option');
            item.setAttribute('aria-selected', 'false');
            item.textContent = text;
            item.addEventListener('click', () => {
                commit(value);
                close();
                focusHost();
            });
            item.addEventListener('mousemove', () => setActive(entries.indexOf(entry)));
            const entry = { value, text, item };
            menu.appendChild(item);
            return entry;
        });

        let currentValue = typeof settings.value === 'string' ? settings.value : (entries[0]?.value ?? '');
        let activeIndex = Math.max(0, entries.findIndex((entry) => entry.value === currentValue));
        let open = false;

        function findEntry(value) {
            return entries.find((entry) => entry.value === value);
        }

        function renderSelection() {
            const entry = findEntry(currentValue);
            label.textContent = entry ? entry.text : '';
            entries.forEach((candidate) => {
                const isSelected = candidate.value === currentValue;
                candidate.item.classList.toggle('is-selected', isSelected);
                candidate.item.setAttribute('aria-selected', String(isSelected));
            });
        }

        function setActive(index) {
            if (!entries.length) {
                return;
            }
            activeIndex = Math.min(entries.length - 1, Math.max(0, index));
            entries.forEach((entry, position) => {
                entry.item.classList.toggle('is-active', position === activeIndex);
            });
            revealActiveOption();
        }

        /**
         * Keep the active option in view by scrolling the menu itself. `scrollIntoView` would
         * scroll whatever ancestor it needed to -- including the page -- which made the whole
         * view jump the first time a menu opened.
         */
        function revealActiveOption() {
            const item = entries[activeIndex]?.item;
            if (!item || typeof item.offsetTop !== 'number' || typeof menu.scrollTop !== 'number') {
                return;
            }
            const top = item.offsetTop;
            const bottom = top + (item.offsetHeight || 0);
            if (top < menu.scrollTop) {
                menu.scrollTop = top;
            } else if (bottom > menu.scrollTop + menu.clientHeight) {
                menu.scrollTop = bottom - menu.clientHeight;
            }
        }

        /** Set the value and tell listeners, exactly as choosing an option in a select would. */
        function commit(value) {
            if (value === currentValue) {
                return;
            }
            currentValue = value;
            renderSelection();
            emitChange(host);
        }

        function position() {
            if (typeof host.getBoundingClientRect !== 'function') {
                return;
            }
            const bounds = host.getBoundingClientRect();
            const viewportHeight = window.innerHeight || 0;
            const spaceBelow = viewportHeight - bounds.bottom;
            menu.style.minWidth = `${Math.round(bounds.width)}px`;
            menu.style.left = `${Math.round(bounds.left)}px`;
            // Flip above the control when there is more room there, so long lists stay usable
            // near the bottom of a short editor.
            if (spaceBelow < 160 && bounds.top > spaceBelow) {
                menu.style.top = 'auto';
                menu.style.bottom = `${Math.round(viewportHeight - bounds.top + 4)}px`;
                menu.style.maxHeight = `${Math.round(bounds.top - 12)}px`;
            } else {
                menu.style.bottom = 'auto';
                menu.style.top = `${Math.round(bounds.bottom + 4)}px`;
                menu.style.maxHeight = `${Math.round(Math.max(120, spaceBelow - 12))}px`;
            }
        }

        function openMenu() {
            if (open || host.disabled || !entries.length) {
                return;
            }
            closeAll();
            open = true;
            OPEN_MENUS.add(close);
            if (document.body) {
                document.body.appendChild(menu);
            }
            menu.classList.remove('hidden');
            host.setAttribute('aria-expanded', 'true');
            host.classList.add('is-open');
            position();
            setActive(entries.findIndex((entry) => entry.value === currentValue));
        }

        function close() {
            if (!open) {
                return;
            }
            open = false;
            OPEN_MENUS.delete(close);
            menu.classList.add('hidden');
            // Detach on close as well as mounting on open. The cube toolbar rebuilds its
            // selects on every redraw, so menus left behind would pile up on the body.
            menu.remove?.();
            host.setAttribute('aria-expanded', 'false');
            host.classList.remove('is-open');
        }

        function focusHost() {
            // preventScroll: focusing an element inside a scrollable pane otherwise scrolls it
            // into view, which is another way the layout can jump.
            host.focus?.({ preventScroll: true });
        }

        host.addEventListener('mousedown', (event) => {
            event.preventDefault?.();
            if (open) {
                close();
            } else {
                openMenu();
            }
        });

        host.addEventListener('keydown', (event) => {
            const key = event.key;
            if (key === 'Escape') {
                if (open) {
                    event.preventDefault?.();
                    close();
                }
                return;
            }
            if (key === 'Tab') {
                close();
                return;
            }
            if (!open && (key === 'Enter' || key === ' ' || key === 'ArrowDown' || key === 'ArrowUp')) {
                event.preventDefault?.();
                openMenu();
                return;
            }
            if (!open) {
                return;
            }
            if (key === 'ArrowDown') {
                event.preventDefault?.();
                setActive(activeIndex + 1);
            } else if (key === 'ArrowUp') {
                event.preventDefault?.();
                setActive(activeIndex - 1);
            } else if (key === 'Home') {
                event.preventDefault?.();
                setActive(0);
            } else if (key === 'End') {
                event.preventDefault?.();
                setActive(entries.length - 1);
            } else if (key === 'Enter' || key === ' ') {
                event.preventDefault?.();
                commit(entries[activeIndex].value);
                close();
            }
        });

        host.addEventListener('blur', () => close());

        // `value` and `disabled` stand in for the select properties the rest of the app uses.
        Object.defineProperty(host, 'value', {
            get: () => currentValue,
            set: (next) => {
                const value = String(next);
                if (!findEntry(value)) {
                    return;
                }
                currentValue = value;
                renderSelection();
            },
            configurable: true,
        });
        Object.defineProperty(host, 'disabled', {
            get: () => host.classList.contains('is-disabled'),
            set: (next) => {
                host.classList.toggle('is-disabled', Boolean(next));
                host.setAttribute('tabindex', next ? '-1' : '0');
                if (next) {
                    close();
                }
            },
            configurable: true,
        });

        renderSelection();
        return host;
    }

    function closeAll() {
        for (const close of Array.from(OPEN_MENUS)) {
            close();
        }
    }

    /**
     * Notify `change` listeners. The webview runs in a real DOM, but the behaviour tests drive
     * these controls through a stub that records handlers instead of dispatching events.
     */
    function emitChange(element) {
        if (typeof element.dispatchEvent === 'function' && typeof Event === 'function') {
            element.dispatchEvent(new Event('change', { bubbles: true }));
            return;
        }
        const handler = element.listeners && element.listeners.change;
        if (typeof handler === 'function') {
            handler();
        }
    }

    if (typeof document.addEventListener === 'function') {
        // A click anywhere else, or any scroll, dismisses an open menu -- it is positioned
        // against the viewport and would otherwise drift away from its control.
        document.addEventListener('mousedown', (event) => {
            const target = event.target;
            const insideMenu = target && typeof target.closest === 'function' && target.closest('.app-select-menu');
            const insideHost = target && typeof target.closest === 'function' && target.closest('.app-select');
            if (!insideMenu && !insideHost) {
                closeAll();
            }
        }, true);
        window.addEventListener?.('resize', closeAll);
        document.addEventListener('scroll', closeAll, true);
    }

    window.createFitsSelect = createFitsSelect;
}());
