// ============================================================================
// PHASE 2: TOOLTIP POPOVER SYSTEM
// ============================================================================
// One floating popover element, event delegation from data-tip on info buttons.
// Hover shows transient (pointer-events: none, dismisses on mouseleave).
// Click pins (pointer-events: auto, has a × close button, persists until
// click-outside or Escape). This replaces all the native title= tooltips so
// the carefully written explanation copy actually gets seen rather than
// hidden behind a 1-second hover delay.

/**
 * @typedef {object} TooltipSystem
 * @property {HTMLElement|null} popover
 * @property {HTMLElement|null} arrow
 * @property {HTMLElement|null} body
 * @property {HTMLElement|null} closeBtn
 * @property {number|undefined} hoverTimer
 * @property {number|undefined} hideTimer
 * @property {Element|null} currentTrigger
 * @property {boolean} pinned
 * @property {() => void} init
 * @property {(trigger: Element|null, pin: boolean) => void} show
 * @property {(trigger: Element|null) => void} resetPinnedPresentation
 * @property {(trigger: Element) => void} position
 * @property {() => void} hide
 * @property {(restoreFocus?: boolean) => void} unpin
 * @property {(container: Element) => void} unpinWithin
 */
/** @type {TooltipSystem} */
const tooltipSystem = {
  popover: null,
  arrow: null,
  body: null,
  closeBtn: null,
  hoverTimer: undefined,
  hideTimer: undefined,
  currentTrigger: null,
  pinned: false,

  init() {
    this.popover = document.getElementById('tooltipPopover');
    this.arrow = document.getElementById('ttArrow');
    this.body = document.getElementById('ttBody');
    this.closeBtn = document.getElementById('ttClose');
    if (!this.popover) return;

    // Hover delegation — fires on any element with data-tip OR class info-btn.
    // Capture-phase listeners on `document` mean these fire for every ancestor
    // of the moving pointer, so a fast sweep across a row of info-buttons can
    // queue many pending setTimeouts. Clear BOTH timers on entry and exit so
    // each new pointer event resets the show/hide schedule cleanly — without
    // this guard, ghost popovers can pop after the pointer has long left.
    document.addEventListener('mouseenter', e => {
      if (this.pinned) return;
      const t = e.target;
      if (!(t instanceof Element)) return;
      const trigger = t.closest('[data-tip]');
      if (!trigger) return;
      clearTimeout(this.hideTimer);
      clearTimeout(this.hoverTimer);
      this.hoverTimer = setTimeout(() => this.show(trigger, false), 180);
    }, true);

    document.addEventListener('mouseleave', e => {
      if (this.pinned) return;
      const t = e.target;
      if (!(t instanceof Element)) return;
      const trigger = t.closest('[data-tip]');
      if (!trigger) return;
      clearTimeout(this.hoverTimer);
      clearTimeout(this.hideTimer);
      this.hideTimer = setTimeout(() => this.hide(), 100);
    }, true);

    // Keyboard parity (WCAG 1.4.13 / 2.1.1): a keyboard user who Tabs onto an info
    // trigger gets the tooltip the way a mouse user gets it on hover. focusin/focusout
    // bubble, so no capture phase needed. Pinned (click-to-pin) state is unaffected.
    document.addEventListener('focusin', e => {
      if (this.pinned) return;
      const trigger = /** @type {Element} */ (e.target).closest && /** @type {Element} */ (e.target).closest('[data-tip]');
      if (!trigger) return;
      clearTimeout(this.hideTimer);
      clearTimeout(this.hoverTimer);
      this.show(trigger, false);
    });
    document.addEventListener('focusout', e => {
      if (this.pinned) return;
      const trigger = /** @type {Element} */ (e.target).closest && /** @type {Element} */ (e.target).closest('[data-tip]');
      if (!trigger) return;
      clearTimeout(this.hoverTimer);
      this.hide();
    });

    // Click on info button → toggle pinned. Click on the popover itself stays open.
    document.addEventListener('click', e => {
      const trigger = /** @type {Element} */ (e.target).closest && /** @type {Element} */ (e.target).closest('[data-tip]');
      if (trigger) {
        e.preventDefault();
        e.stopPropagation();
        if (this.pinned && this.currentTrigger === trigger) {
          this.unpin();
        } else {
          this.show(trigger, true);
        }
        return;
      }
      // Click outside popover and outside any trigger → close pinned popover
      if (this.pinned && !(/** @type {Element} */ (e.target).closest && /** @type {Element} */ (e.target).closest('.tooltip-popover'))) {
        this.unpin();
      }
    });

    /** @type {HTMLElement} */ (this.closeBtn).addEventListener('click', e => {
      e.stopPropagation();
      this.unpin(true);
    });

    // WCAG 1.4.13 dismissible: Escape hides a focus- or hover-shown explanation without
    // moving focus; focusin or a fresh hover re-arms it. No stopPropagation, so the
    // header panels' own Escape handling still runs.
    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      if (this.pinned) this.unpin(true);
      else if (/** @type {HTMLElement} */ (this.popover).classList.contains('visible')) {
        clearTimeout(this.hoverTimer);
        this.hide();
      }
    });

    // A real element, not a pseudo-element, so the pointer can rest on #iconTip (WCAG
    // 1.4.13 hoverable) while its clicks never reach the button. Escape hides it without
    // moving focus, and leaving the pointer or focus re-arms it; no stopPropagation, so
    // the header panels' own Escape handling still runs.
    const TIP_TRIGGER = '[data-icon-tip]';
    const isTipTrigger = (/** @type {EventTarget|null} */ el) => el instanceof Element && el.matches(TIP_TRIGGER);
    const iconTip = /** @type {HTMLElement} */ (document.getElementById('iconTip'));
    /** @type {Element|null} */
    let iconTrigger = null;
    let iconTipDismissed = false;
    /** @type {number|undefined} */
    let iconTipTimer;
    const iconTipHeld = (/** @type {Element} */ trigger) => trigger.matches(':hover') || iconTip.matches(':hover')
      || !!trigger.closest('#toolsPanel')?.matches(':hover');
    const removeIconDescription = (/** @type {Element} */ trigger) => {
      const ids = (trigger.getAttribute('aria-describedby') || '').split(/\s+/).filter(id => id && id !== iconTip.id);
      if (ids.length) trigger.setAttribute('aria-describedby', ids.join(' '));
      else trigger.removeAttribute('aria-describedby');
    };
    const placeIconTip = () => {
      const trigger = iconTrigger;
      if (!trigger) return;
      const toolsPanel = /** @type {HTMLElement|null} */ (trigger.closest('#toolsPanel'));
      if (toolsPanel?.inert) { hideIconTip(); return; }
      iconTip.style.maxHeight = '';
      if (!trigger.isConnected || !trigger.checkVisibility()) { hideIconTip(); return; }
      const r = trigger.getBoundingClientRect();
      let box = iconTip.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const vh = document.documentElement.clientHeight;
      if (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) { hideIconTip(); return; }
      iconTip.style.right = 'auto';
      if (toolsPanel) {
        const group = toolsPanel.getBoundingClientRect();
        // The panel slides while it opens; the tip must clear where it settles. Removing a
        // mid-slide offset can land a float's width inside that edge, so round it outward.
        const slide = new DOMMatrixReadOnly(getComputedStyle(toolsPanel).transform).f;
        const groupTop = Math.floor(group.top - slide);
        const groupBottom = Math.ceil(group.bottom - slide);
        const below = Math.max(0, vh - 8 - groupBottom);
        const above = Math.max(0, groupTop - 8);
        const useBelow = box.height <= below || (box.height > above && below >= above);
        if (box.height > below && box.height > above) {
          iconTip.style.maxHeight = `${useBelow ? below : above}px`;
          box = iconTip.getBoundingClientRect();
        }
        iconTip.style.left = `${Math.max(8, Math.min(group.right - box.width, vw - box.width - 8))}px`;
        iconTip.style.top = `${useBelow ? groupBottom : groupTop - box.height}px`;
        return;
      }
      iconTip.style.left = `${Math.max(8, Math.min(r.right - box.width, vw - box.width - 8))}px`;
      const below = r.bottom;
      const above = r.top - box.height;
      iconTip.style.top = `${Math.max(8, Math.min(below + box.height <= vh - 8 ? below : above, vh - box.height - 8))}px`;
    };
    const iconTipPositionObserver = new MutationObserver(() => {
      if (iconTip.classList.contains('is-open')) placeIconTip();
    });
    const showIconTip = (/** @type {Element} */ trigger) => {
      if (trigger.getAttribute('aria-expanded') === 'true') return;
      clearTimeout(iconTipTimer);
      if (iconTipDismissed && trigger === iconTrigger) return;
      iconTipDismissed = false;
      if (iconTrigger) removeIconDescription(iconTrigger);
      if (trigger !== iconTrigger) iconTipPositionObserver.disconnect();
      iconTrigger = trigger;
      const copy = trigger.getAttribute('data-icon-tip');
      iconTip.textContent = copy;
      iconTip.classList.add('is-open');
      const label = trigger.querySelector('.sb-label');
      const repeatsVisibleText = trigger.textContent.trim() === copy && (!label || label.checkVisibility());
      if (trigger.getAttribute('aria-label') !== copy && !repeatsVisibleText) {
        const ids = (trigger.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
        trigger.setAttribute('aria-describedby', [...ids, iconTip.id].join(' '));
      }
      if (trigger.matches('[data-usage-pr-dot], [data-usage-pr-cycle-dot]')) iconTipPositionObserver.observe(trigger, { attributeFilter: ['style'] });
      placeIconTip();
    };
    const hideIconTip = () => {
      iconTipPositionObserver.disconnect();
      iconTip.classList.remove('is-open');
      if (iconTrigger) removeIconDescription(iconTrigger);
    };
    document.addEventListener('mouseenter', e => {
      if (e.target === iconTip) clearTimeout(iconTipTimer);
      else if (isTipTrigger(e.target)) showIconTip(/** @type {Element} */ (e.target));
    }, true);
    document.addEventListener('mouseleave', e => {
      if (e.target !== iconTip && e.target !== iconTrigger?.closest('#toolsPanel')
        && !(e.target instanceof Element && e.target.matches(TIP_TRIGGER))) return;
      clearTimeout(iconTipTimer);
      iconTipTimer = setTimeout(() => {
        const trigger = iconTrigger;
        if (!trigger || iconTipHeld(trigger)) return;
        iconTipDismissed = false;
        if (!trigger.matches(':focus-visible')) hideIconTip();
      }, 100);
    }, true);
    document.addEventListener('focusin', e => {
      if (isTipTrigger(e.target) && /** @type {Element} */ (e.target).matches(':focus-visible')) showIconTip(/** @type {Element} */ (e.target));
    });
    document.addEventListener('focusout', e => {
      const trigger = iconTrigger;
      if (!trigger || e.target !== trigger) return;
      iconTipDismissed = false;
      if (!iconTipHeld(trigger)) hideIconTip();
    });
    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || !iconTip.classList.contains('is-open')) return;
      iconTipDismissed = true;
      hideIconTip();
    });
    // A trigger's own open popup sits where its tip would, so the tip stays out of its
    // way; an observer, since the triggers' click handlers stop propagation. It also
    // watches removals: a control redrawn on click never reports the pointer or focus leaving, and a
    // removed trigger's copy is cleared so it cannot outlive it while the tip fades. The
    // open tip follows its trigger's changed tip text.
    new MutationObserver(() => {
      if (/** @type {HTMLElement} */ (this.popover).classList.contains('visible') && this.currentTrigger && !this.currentTrigger.isConnected) this.unpin();
      const trigger = iconTrigger;
      if (!trigger) return;
      if (!trigger.isConnected) {
        iconTip.textContent = '';
        hideIconTip();
        return;
      }
      if (!iconTip.classList.contains('is-open')) return;
      if (trigger.getAttribute('aria-expanded') === 'true') hideIconTip();
      else if (iconTip.textContent !== trigger.getAttribute('data-icon-tip')) {
        iconTip.textContent = trigger.getAttribute('data-icon-tip');
        placeIconTip();
      } else if (trigger.closest('#toolsPanel')) placeIconTip();
    }).observe(document.body, { attributes: true, attributeFilter: ['aria-expanded', 'data-icon-tip'], childList: true, subtree: true });

    // Scroll on capture phase fires for every nested scroll container, which
    // means rapid scrolls on long pages can call position() many times per
    // frame. rAF-coalesce so we reposition at most once per frame. The
    // not-pinned hide() is also throttled — there's no value in calling it
    // mid-frame, and unthrottled the original was the main cost we saw.
    let scrollScheduled = false;
    window.addEventListener('scroll', () => {
      if (scrollScheduled) return;
      scrollScheduled = true;
      requestAnimationFrame(() => {
        scrollScheduled = false;
        if (this.pinned && this.currentTrigger) this.position(this.currentTrigger);
        else if (!this.pinned) this.hide();
        if (iconTip.classList.contains('is-open')) placeIconTip();
      });
    }, true);
    // Resize is naturally rate-limited by the browser, but coalesce too for
    // consistency and to avoid layout thrash when the user drags a corner.
    let resizeScheduled = false;
    window.addEventListener('resize', () => {
      if (resizeScheduled) return;
      resizeScheduled = true;
      requestAnimationFrame(() => {
        resizeScheduled = false;
        if (/** @type {HTMLElement} */ (this.popover).classList.contains('visible') && this.currentTrigger) this.position(this.currentTrigger);
        if (iconTip.classList.contains('is-open')) placeIconTip();
      });
    });
  },

  show(trigger, pin) {
    if (!trigger?.isConnected || !this.popover) return;
    const text = trigger.getAttribute('data-tip');
    if (!text) return;
    // Any pending hover/hide schedules from a previous trigger are now stale —
    // either we're handling a new trigger or a click-to-pin happened during
    // the hide window. Cancel both timers so a queued callback can't override
    // the state we're about to set.
    clearTimeout(this.hoverTimer);
    clearTimeout(this.hideTimer);
    // Moving straight from one trigger to another (hover/focus A → B without a hide
    // in between) must not leave A pointing at the popover that now describes B.
    if (this.currentTrigger && this.currentTrigger !== trigger) {
      this.currentTrigger.removeAttribute('aria-describedby');
      if (this.pinned) {
        this.resetPinnedPresentation(this.currentTrigger);
      } else {
        // A pinned trigger also carries aria-expanded="true" — clear it
        // here too, or re-pinning onto a different trigger leaves the old one stuck
        // expanded (and visually highlighted) with no popover actually shown.
        this.currentTrigger.removeAttribute('aria-expanded');
      }
    }
    /** @type {HTMLElement} */ (this.popover).querySelectorAll('.tt-headline-link, .tt-coach-link').forEach(el => el.remove());
    this.currentTrigger = trigger;
    // The tier rule says a tooltip is one short paragraph, which needs no markup, so
    // there is no raw-HTML branch and no innerHTML sink on
    // the tooltip path. tooltip-hierarchy.spec.ts asserts no data-tip-html attribute
    // survives anywhere, so a reintroduced rich tip fails rather than silently rendering
    // as escaped text.
    /** @type {HTMLElement} */ (this.body).textContent = text;
    /** @type {HTMLElement|null} */
    let focusTarget = null;
    if (pin) {
      this.pinned = true;
      /** @type {HTMLElement} */ (this.popover).classList.add('pinned');
      /** @type {HTMLElement} */ (this.popover).setAttribute('role', 'dialog');
      /** @type {HTMLElement} */ (this.popover).setAttribute('aria-modal', 'false');
      const triggerLabel = trigger.getAttribute('aria-label') || 'Help';
      /** @type {HTMLElement} */ (this.popover).setAttribute('aria-label', `Explanation: ${triggerLabel}`);
      trigger.removeAttribute('aria-describedby');
      trigger.setAttribute('aria-expanded', 'true');
      trigger.setAttribute('aria-controls', /** @type {HTMLElement} */ (this.popover).id);
      trigger.setAttribute('aria-haspopup', 'dialog');
      const guideId = trigger.getAttribute('data-coach-guide');
      const coachLabel = trigger.getAttribute('data-coach-link');
      if (guideId !== null && coachLabel !== null) {
        const action = document.createElement('button');
        action.type = 'button';
        action.className = 'btn btn-ghost tt-coach-link';
        action.textContent = coachLabel;
        action.dataset.coachGuide = guideId;
        action.addEventListener('click', e => {
          e.stopPropagation();
          if (window.openCoachGuide(/** @type {string} */ (action.dataset.coachGuide))) this.unpin();
        });
        /** @type {HTMLElement} */ (this.body).insertAdjacentElement('afterend', action);
        focusTarget = action;
      } else {
        focusTarget = this.closeBtn;
      }
      const tileId = /** @type {HTMLElement} */ (trigger).dataset.headlineDetails;
      if (tileId !== undefined) {
        const action = document.createElement('button');
        action.type = 'button';
        action.className = 'btn btn-ghost tt-headline-link';
        action.textContent = 'View full details in Coach';
        action.addEventListener('click', e => {
          e.stopPropagation();
          openHeadlineDetails(tileId);
        });
        /** @type {HTMLElement} */ (this.body).insertAdjacentElement('afterend', action);
        focusTarget = action;
      }
    } else {
      // Associate transient prose with its trigger so AT announces the tooltip.
      trigger.setAttribute('aria-describedby', /** @type {HTMLElement} */ (this.popover).id);
    }
    this.position(trigger);
    /** @type {HTMLElement} */ (this.popover).classList.add('visible');
    if (focusTarget) focusTarget.focus();
  },

  resetPinnedPresentation(trigger) {
    /** @type {HTMLElement} */ (this.popover).setAttribute('role', 'tooltip');
    /** @type {HTMLElement} */ (this.popover).removeAttribute('aria-label');
    /** @type {HTMLElement} */ (this.popover).removeAttribute('aria-modal');
    /** @type {HTMLElement} */ (this.popover).querySelectorAll('.tt-headline-link, .tt-coach-link').forEach(el => el.remove());
    if (!trigger) return;
    trigger.setAttribute('aria-expanded', 'false');
    trigger.removeAttribute('aria-controls');
    trigger.removeAttribute('aria-haspopup');
  },

  position(trigger) {
    const triggerRect = trigger.getBoundingClientRect();
    const popRect = /** @type {HTMLElement} */ (this.popover).getBoundingClientRect();
    const vw = window.innerWidth;
    const margin = 8;
    const gap = 10;

    // Default: place above the trigger, centre-aligned.
    let top = triggerRect.top - popRect.height - gap;
    let arrowTop = popRect.height - 4;
    let placement = 'top';
    // Flip below if there isn't enough room above.
    if (top < margin) {
      top = triggerRect.bottom + gap;
      arrowTop = -4;
      placement = 'bottom';
    }

    let left = triggerRect.left + (triggerRect.width / 2) - (popRect.width / 2);
    // Clamp horizontally to viewport.
    if (left < margin) left = margin;
    if (left + popRect.width > vw - margin) left = vw - margin - popRect.width;

    /** @type {HTMLElement} */ (this.popover).style.top = `${top}px`;
    /** @type {HTMLElement} */ (this.popover).style.left = `${left}px`;

    // Arrow horizontal position: anchor under the trigger centre.
    const arrowLeft = (triggerRect.left + triggerRect.width / 2) - left - 4;
    /** @type {HTMLElement} */ (this.arrow).style.left = `${Math.max(8, Math.min(popRect.width - 16, arrowLeft))}px`;
    /** @type {HTMLElement} */ (this.arrow).style.top = `${arrowTop}px`;
    // Flip the arrow's borders so it points the right way.
    if (placement === 'bottom') {
      /** @type {HTMLElement} */ (this.arrow).style.borderLeft = 'none';
      /** @type {HTMLElement} */ (this.arrow).style.borderTop = 'none';
      /** @type {HTMLElement} */ (this.arrow).style.borderRight = '1px solid var(--border)';
      /** @type {HTMLElement} */ (this.arrow).style.borderBottom = '1px solid var(--border)';
    } else {
      /** @type {HTMLElement} */ (this.arrow).style.borderLeft = '1px solid var(--border)';
      /** @type {HTMLElement} */ (this.arrow).style.borderTop = '1px solid var(--border)';
      /** @type {HTMLElement} */ (this.arrow).style.borderRight = 'none';
      /** @type {HTMLElement} */ (this.arrow).style.borderBottom = 'none';
    }
  },

  hide() {
    if (this.pinned) return;
    /** @type {HTMLElement} */ (this.popover).classList.remove('visible');
    if (this.currentTrigger) this.currentTrigger.removeAttribute('aria-describedby');
    this.currentTrigger = null;
  },

  unpin(restoreFocus = false) {
    clearTimeout(this.hoverTimer);
    clearTimeout(this.hideTimer);
    const trigger = this.currentTrigger;
    /** @type {HTMLElement} */ (this.popover).classList.remove('pinned');
    this.resetPinnedPresentation(trigger);
    // Keep the guard raised through focus restoration so focusin cannot reopen
    // the transient tooltip we are in the middle of dismissing.
    if (restoreFocus && trigger?.isConnected) /** @type {HTMLElement} */ (trigger).focus();
    this.pinned = false;
    this.hide();
  },

  // A closing surface takes its pinned tip with it; focus is not sent back into it.
  unpinWithin(container) {
    if (this.pinned && container.contains(this.currentTrigger)) this.unpin();
  },
};
