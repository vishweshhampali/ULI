// Help, privacy and terms: the "On this page" list beside the text on wide screens, built from the page's headings.
// It marks the section being read. No third-party code; the page works the same without it.
const toc = document.querySelector('.doc-toc');
if (toc) {
  const slug = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  const used = new Set([...document.querySelectorAll('[id]')].map((e) => e.id));
  const title = document.createElement('b');
  title.textContent = 'On this page';
  toc.append(title);
  const links = [];
  for (const h of document.querySelectorAll('.doc-body h2')) {
    // A heading that opens a section with an ID links to the section; otherwise the heading gets its own ID.
    const sec = h.parentElement.matches('section[id]') && h.parentElement.firstElementChild === h ? h.parentElement : null;
    let id = sec ? sec.id : h.id;
    if (!id) {
      id = slug(h.textContent) || 'part';
      for (let i = 2; used.has(id); i++) id = `${slug(h.textContent)}-${i}`;
      used.add(id);
      h.id = id;
    }
    const a = document.createElement('a');
    a.href = `#${id}`;
    a.textContent = h.textContent;
    toc.append(a);
    links.push([sec || h, a]);
  }
  // The section nearest the top of the screen is marked as the one being read.
  const mark = () => {
    let current = links[0];
    for (const l of links) if (l[0].getBoundingClientRect().top < 140) current = l;
    for (const [, a] of links) a.classList.toggle('on', current && a === current[1]);
  };
  addEventListener('scroll', mark, { passive: true });
  mark();
}
