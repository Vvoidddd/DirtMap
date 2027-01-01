const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function setupReveal() {
  const groups = [
    [".hero-copy", 0],
    [".field-note", 110],
    [".product-frame", 60],
    [".section-copy", 0],
    [".feature-list li", 70],
    [".install-section > *", 90],
    [".project-section > *", 90],
  ];

  const revealItems = [];
  for (const [selector, stagger] of groups) {
    document.querySelectorAll(selector).forEach((element, index) => {
      element.classList.add("reveal");
      element.style.setProperty("--reveal-delay", `${Math.min(index * stagger, 280)}ms`);
      revealItems.push(element);
    });
  }

  if (reducedMotion || !("IntersectionObserver" in window)) {
    revealItems.forEach((element) => element.classList.add("is-visible"));
    return;
  }

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("is-visible");
        observer.unobserve(entry.target);
      }
    },
    { rootMargin: "0px 0px -8% 0px", threshold: 0.08 },
  );
  revealItems.forEach((element) => observer.observe(element));
}

function setupScrollMotion() {
  const progress = document.querySelector(".scroll-progress");
  const header = document.querySelector(".site-header");
  let scheduled = false;

  const update = () => {
    const scrollable = document.documentElement.scrollHeight - window.innerHeight;
    const ratio = scrollable > 0 ? Math.min(1, window.scrollY / scrollable) : 0;
    progress.style.transform = `scaleX(${ratio})`;
    header.classList.toggle("is-scrolled", window.scrollY > 22);
    scheduled = false;
  };

  window.addEventListener(
    "scroll",
    () => {
      if (scheduled) return;
      scheduled = true;
      window.requestAnimationFrame(update);
    },
    { passive: true },
  );
  update();
}

function setupPreviewMotion() {
  const frame = document.querySelector(".product-frame");
  if (!frame || reducedMotion) return;

  let frameRequest = 0;
  frame.addEventListener("pointermove", (event) => {
    const bounds = frame.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width - 0.5;
    const y = (event.clientY - bounds.top) / bounds.height - 0.5;
    if (frameRequest) return;
    frameRequest = window.requestAnimationFrame(() => {
      frame.style.setProperty("--tilt-y", `${x * 1.1}deg`);
      frame.style.setProperty("--tilt-x", `${y * -0.8}deg`);
      frameRequest = 0;
    });
  });
  frame.addEventListener("pointerleave", () => {
    frame.style.setProperty("--tilt-y", "0deg");
    frame.style.setProperty("--tilt-x", "0deg");
  });
}

setupReveal();
setupScrollMotion();
setupPreviewMotion();
