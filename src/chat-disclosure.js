// Measure the intact Markdown at its current width, including hydrated images.
export function previewHeight(heights, limit) {
  const boundary = heights.findLast(height => height <= limit);
  return boundary >= limit * 0.6 ? boundary : limit;
}

export function installChatDisclosure(Alpine) {
  Alpine.directive('chat-disclosure', (container, { expression }, { cleanup, effect, evaluateLater }) => {
    const content = container.firstElementChild.firstElementChild;
    const toggle = container.lastElementChild;
    let expanded = false;
    let identity;
    let frame;
    function measure() {
      frame = undefined;
      const height = content.offsetHeight;
      const line = parseFloat(getComputedStyle(content).lineHeight) || 22;
      const limit = 20 * line;
      toggle.hidden = height <= limit;
      toggle.textContent = expanded ? 'See less' : 'See more…';
      toggle.setAttribute('aria-expanded', String(expanded));
      if (expanded || toggle.hidden) {
        container.style.removeProperty('--preview-height');
        return;
      }
      const top = content.getBoundingClientRect().top;
      const heights = [];
      for (const block of content.children) {
        const bottom = block.getBoundingClientRect().bottom - top;
        if (bottom > limit) break;
        heights.push(bottom);
      }
      container.style.setProperty('--preview-height', previewHeight(heights, limit) + 'px');
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(measure);
    }
    const evaluate = evaluateLater(expression);
    effect(() => evaluate(value => {
      if (identity !== value) expanded = false;
      identity = value;
      schedule();
    }));
    const observer = new ResizeObserver(schedule);
    observer.observe(content);
    function change(event) {
      event.stopPropagation();
      expanded = !expanded;
      measure();
      if (!expanded) container.scrollIntoView({ block: 'nearest' });
    }
    toggle.addEventListener('click', change);
    cleanup(() => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      toggle.removeEventListener('click', change);
    });
  });
}
