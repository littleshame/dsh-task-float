window.__ModuleLoader__.load({
  id: 'dsh-task-float',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NAMESPACE = 'task-float';
    /**
     * Document-relative so the app keeps working under a mounted prefix; the
     * Host registers the same route below `/api` (`OPEN_ROUTE` in index.js).
     */
    const OPEN_ROUTE = 'api/task-float/requests';
    const RETRY_MIN_MS = 1000;
    const RETRY_MAX_MS = 30_000;

    const CSS = `
      .tf-menu-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        width: 100%;
        padding: 6px 10px;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--dsw-alias-text-primary, inherit);
        font: inherit;
        font-size: 13px;
        line-height: 20px;
        text-align: left;
        cursor: pointer;
      }
      .tf-menu-row:hover { background: var(--dsw-alias-bg-hover, rgba(127,127,127,0.12)); }
      .tf-menu-icon { flex: none; color: var(--dsw-alias-text-secondary, inherit); }
    `;

    /**
     * The plugin's own window mark, drawn inline so the row needs no asset
     * request and follows the host's text colour in either theme.
     */
    function MenuIcon() {
      return h('svg', {
        className: 'tf-menu-icon',
        width: 14,
        height: 14,
        viewBox: '0 0 14 14',
        'aria-hidden': true,
        focusable: false,
      },
        h('rect', { x: 1.5, y: 1.8, width: 11, height: 10.4, rx: 1.6, fill: 'none', stroke: 'currentColor', strokeWidth: 1.2 }),
        h('line', { x1: 1.5, y1: 5, x2: 12.5, y2: 5, stroke: 'currentColor', strokeWidth: 1.2 }),
        h('rect', { x: 3.6, y: 7, width: 5.2, height: 1.4, rx: 0.7, fill: 'currentColor' }),
        h('rect', { x: 3.6, y: 9.6, width: 7.6, height: 1.4, rx: 0.7, fill: 'currentColor', opacity: 0.55 }),
      );
    }

    function ShowButton({ t, show }) {
      return h(React.Fragment, null,
        h('style', null, CSS),
        h('button', { type: 'button', role: 'menuitem', className: 'tf-menu-row', onClick: show },
          h('span', null, t('show')),
          h(MenuIcon),
        ),
      );
    }

    /**
     * Hold one long poll open on the Host and navigate for every Session it
     * hands over. The floating window runs in its own process, so this route is
     * the only way a card click can reach the GUI.
     * @param ctx - Client plugin context.
     */
    function watchOpenRequests(ctx) {
      const controller = new AbortController();
      let stopped = false;
      let since;
      let boot;
      let delay = RETRY_MIN_MS;
      let timer = null;

      const sleep = (ms) => new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
      });

      /** Navigate to one Session, degrading quietly when the UI is absent. */
      const open = (id) => {
        const workspace = ctx.uiWorkspace;
        if (!workspace || typeof workspace.openSession !== 'function') {
          console.warn('task-float: session navigation unavailable, cannot open', id);
          return;
        }
        try {
          workspace.openSession(id);
        } catch (error) {
          console.warn('task-float: could not open session', id, error);
        }
      };

      void (async () => {
        while (!stopped) {
          try {
            const query = since === undefined ? '' : `?since=${since}&boot=${encodeURIComponent(boot)}`;
            const response = await fetch(OPEN_ROUTE + query, {
              signal: controller.signal,
              headers: { accept: 'application/json' },
              cache: 'no-store',
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const body = await response.json();
            since = body.head;
            boot = body.boot;
            delay = RETRY_MIN_MS;
            for (const id of body.items ?? []) open(id);
          } catch {
            if (stopped) return;
            await sleep(delay);
            delay = Math.min(delay * 2, RETRY_MAX_MS);
          }
        }
      })();

      ctx.effect(() => () => {
        stopped = true;
        controller.abort();
        if (timer !== null) clearTimeout(timer);
      });
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.settings'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register('taskFloat', {
          en: { show: 'Show task float' },
          zh: { show: '显示任务悬浮窗' },
        }));
        const t = ctx.locale.bind('taskFloat');

        ctx.slots.inject('sidebar.panellist.actions', () => ctx.slots.register({
          name: 'sidebar.panellist.actions',
          id: 'task-float',
          locale: 'taskFloat',
          inject: () => ({
            show: () => { void ctx.remote.settings.update(NAMESPACE, { enabled: true }, undefined).catch(() => {}); },
          }),
        }, ShowButton));

        watchOpenRequests(ctx);
      },
    };
  },
});
