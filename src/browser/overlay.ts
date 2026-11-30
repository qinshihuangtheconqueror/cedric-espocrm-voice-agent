export const OVERLAY_INIT_SCRIPT = `
(() => {
  if (window.__cedricOverlayInstalled) return;
  window.__cedricOverlayInstalled = true;

  const STYLE_ID = '__cedric_overlay_style';
  const HL_ID = '__cedric_hl';
  const CURSOR_ID = '__cedric_cursor';
  const BADGE_ID = '__cedric_badge';

  function ensureElements() {
    if (!document.body || !document.head) return null;

    if (!document.getElementById(STYLE_ID)) {
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = \`
        #@HL {
          position: fixed;
          pointer-events: none;
          z-index: 2147483645;
          border: 2.5px solid #ff6b2c;
          border-radius: 8px;
          background: rgba(255, 107, 44, 0.08);
          box-shadow: 0 0 0 4px rgba(255, 107, 44, 0.18), 0 0 22px rgba(255, 107, 44, 0.35);
          transition: all 0.25s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.2s ease;
          opacity: 0;
        }
        #@BADGE {
          position: fixed;
          pointer-events: none;
          z-index: 2147483646;
          background: #14171f;
          color: #fff;
          border: 1px solid rgba(255, 107, 44, 0.7);
          border-radius: 999px;
          padding: 4px 10px;
          font: 600 12px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          box-shadow: 0 6px 20px rgba(0,0,0,0.35);
          white-space: nowrap;
          transition: all 0.25s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.2s ease;
          opacity: 0;
        }
        #@CURSOR {
          position: fixed;
          top: 0;
          left: 0;
          width: 28px;
          height: 28px;
          pointer-events: none;
          z-index: 2147483647;
          transition: transform 0.3s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.2s ease;
          transform: translate3d(640px, 360px, 0);
          opacity: 0;
          filter: drop-shadow(0 3px 6px rgba(0,0,0,0.45));
        }
        .__cedric_ripple {
          position: fixed;
          width: 28px;
          height: 28px;
          margin-left: -14px;
          margin-top: -14px;
          border-radius: 999px;
          border: 2.5px solid #ff6b2c;
          pointer-events: none;
          z-index: 2147483647;
          animation: __cedric_rip 0.55s ease-out forwards;
        }
        @keyframes __cedric_rip {
          0% { transform: scale(0.3); opacity: 0.95; }
          100% { transform: scale(2.1); opacity: 0; }
        }
      \`
      .replaceAll('@HL', HL_ID)
      .replaceAll('@BADGE', BADGE_ID)
      .replaceAll('@CURSOR', CURSOR_ID);
      document.head.appendChild(style);
    }

    let hl = document.getElementById(HL_ID);
    if (!hl) {
      hl = document.createElement('div');
      hl.id = HL_ID;
      document.body.appendChild(hl);
    }

    let badge = document.getElementById(BADGE_ID);
    if (!badge) {
      badge = document.createElement('div');
      badge.id = BADGE_ID;
      document.body.appendChild(badge);
    }

    let cursor = document.getElementById(CURSOR_ID);
    if (!cursor) {
      cursor = document.createElement('div');
      cursor.id = CURSOR_ID;
      cursor.innerHTML = '<svg viewBox="0 0 28 28" width="28" height="28"><path d="M4 2 L24 13 L15 16 L11 25 Z" fill="#ff6b2c" stroke="#ffffff" stroke-width="2" stroke-linejoin="round"/></svg>';
      document.body.appendChild(cursor);
    }

    return { hl, badge, cursor };
  }

  window.__cedricOverlay = {
    highlight(selector, label, doRipple) {
      const els = ensureElements();
      if (!els) return false;
      const target = document.querySelector(selector);
      if (!target) return false;

      target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      const rect = target.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return false;

      const pad = 4;
      els.hl.style.left = (rect.left - pad) + 'px';
      els.hl.style.top = (rect.top - pad) + 'px';
      els.hl.style.width = (rect.width + pad * 2) + 'px';
      els.hl.style.height = (rect.height + pad * 2) + 'px';
      els.hl.style.opacity = '1';

      const cx = rect.left + Math.min(rect.width * 0.5, 42);
      const cy = rect.top + rect.height * 0.5;
      els.cursor.style.transform = 'translate3d(' + cx + 'px, ' + cy + 'px, 0)';
      els.cursor.style.opacity = '1';

      if (label) {
        els.badge.textContent = 'Cedric: ' + label;
        const badgeTop = rect.top > 36 ? rect.top - 32 : rect.bottom + 8;
        els.badge.style.left = Math.max(8, rect.left) + 'px';
        els.badge.style.top = badgeTop + 'px';
        els.badge.style.opacity = '1';
      } else {
        els.badge.style.opacity = '0';
      }

      if (doRipple) {
        const ripple = document.createElement('div');
        ripple.className = '__cedric_ripple';
        ripple.style.left = cx + 'px';
        ripple.style.top = cy + 'px';
        document.body.appendChild(ripple);
        setTimeout(() => ripple.remove(), 600);
      }

      return true;
    },
    clear() {
      const hl = document.getElementById(HL_ID);
      const badge = document.getElementById(BADGE_ID);
      if (hl) hl.style.opacity = '0';
      if (badge) badge.style.opacity = '0';
    }
  };
})();
`;
