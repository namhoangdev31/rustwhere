(() => {
  const meta = document.querySelector('meta[name="color-scheme"]');
  const root = document.documentElement;
  const toggleBtn = document.getElementById('theme-toggle');
  const darkMql = window.matchMedia('(prefers-color-scheme: dark)');

  function applyTheme(scheme) {
    if (scheme === 'light' || scheme === 'dark') {
      meta?.setAttribute('content', scheme);
      root.dataset.theme = scheme;
    } else {
      meta?.setAttribute('content', 'light dark');
      delete root.dataset.theme;
    }
  }

  function currentRenderedScheme() {
    const explicit = root.dataset.theme;
    if (explicit === 'light' || explicit === 'dark') return explicit;
    return darkMql.matches ? 'dark' : 'light';
  }

  toggleBtn?.addEventListener('click', () => {
    const systemScheme = darkMql.matches ? 'dark' : 'light';
    const nextScheme = currentRenderedScheme() === 'dark' ? 'light' : 'dark';
    try {
      if (nextScheme === systemScheme) {
        localStorage.removeItem('color-scheme');
        applyTheme(null);
      } else {
        localStorage.setItem('color-scheme', nextScheme);
        applyTheme(nextScheme);
      }
    } catch {
      applyTheme(nextScheme);
    }
  });

  window.addEventListener('storage', (event) => {
    if (event.key === 'color-scheme') {
      applyTheme(event.newValue);
    }
  });

  const menuBtn = document.getElementById('menu-toggle');
  const nav = document.getElementById('primary-nav');

  function setMenuOpen(open) {
    if (!menuBtn || !nav) return;
    nav.classList.toggle('is-open', open);
    menuBtn.setAttribute('aria-expanded', String(open));
  }

  menuBtn?.addEventListener('click', () => {
    setMenuOpen(!nav?.classList.contains('is-open'));
  });

  nav?.addEventListener('click', (event) => {
    if (event.target.closest('a')) {
      setMenuOpen(false);
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && nav?.classList.contains('is-open')) {
      setMenuOpen(false);
      menuBtn?.focus();
    }
  });

  for (const list of document.querySelectorAll('[role="tablist"]')) {
    const tabs = Array.from(list.querySelectorAll('[role="tab"]'));
    const panels = tabs.map((tab) => document.querySelector(`[aria-labelledby="${tab.id}"]`));

    function selectTab(targetTab, focusTab = false) {
      tabs.forEach((tab, index) => {
        const active = tab === targetTab;
        tab.setAttribute('aria-selected', String(active));
        tab.tabIndex = active ? 0 : -1;

        const panel = panels[index];
        if (panel) {
          if (active) {
            panel.removeAttribute('hidden');
            panel.tabIndex = 0;
          } else {
            panel.setAttribute('hidden', 'until-found');
            panel.removeAttribute('tabindex');
          }
        }
      });

      targetTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      if (focusTab) targetTab.focus();
    }

    tabs.forEach((tab, index) => {
      tab.addEventListener('click', () => selectTab(tab));
      tab.addEventListener('keydown', (event) => {
        let nextIndex = index;
        if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
        else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
        else if (event.key === 'Home') nextIndex = 0;
        else if (event.key === 'End') nextIndex = tabs.length - 1;
        else return;

        event.preventDefault();
        selectTab(tabs[nextIndex], true);
      });

      const panel = panels[index];
      panel?.addEventListener('beforematch', () => selectTab(tab));
    });
  }

  const copyTimers = new WeakMap();

  function setCopyFeedback(button, ok) {
    const tip = button.nextElementSibling;
    if (!tip) return;
    clearTimeout(copyTimers.get(button));
    button.removeAttribute('data-copied');
    button.removeAttribute('data-failed');
    tip.textContent = ok ? 'Copied' : 'Copy failed';
    button.setAttribute(ok ? 'data-copied' : 'data-failed', '');

    copyTimers.set(
      button,
      setTimeout(() => {
        button.removeAttribute('data-copied');
        button.removeAttribute('data-failed');
        tip.textContent = '';
      }, 2000)
    );
  }

  function fallbackCopy(text) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }

  document.addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-copy-target]');
    if (!button) return;

    const target = document.getElementById(button.dataset.copyTarget);
    const text = target?.textContent?.trim();
    if (!text) return;

    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        setCopyFeedback(button, true);
        return;
      } catch {
        // Fall through to execCommand fallback
      }
    }

    setCopyFeedback(button, fallbackCopy(text));
  });
})();
