"""portrait.html: the promo's scenes and timeline, laid out for 1080x1920 (stories, reels, shorts).
Built from index.html plus a style block that moves things; run again after editing index.html."""
src = open('index.html', encoding='utf-8').read().replace('\r\n', '\n')

def sub(s, old, new):
    assert s.count(old) == 1, old
    return s.replace(old, new)

s = src
s = sub(s, '<meta name="viewport" content="width=1920, height=1080">', '<meta name="viewport" content="width=1080, height=1920">')
s = sub(s, '<!-- Comeagain promo, 24 seconds, 1920x1080. Made with HyperFrames: npm run assets, then npm run preview / npm run render. -->',
        '<!-- GENERATED from index.html by make-portrait.py: edit index.html, then run python make-portrait.py.\n'
        '     Comeagain promo, portrait: 24 seconds, 1080x1920 (stories, reels, shorts). Render: npm run render:portrait -->')
s = sub(s, 'data-composition-id="promo" data-start="0" data-duration="24" data-fps="30" data-width="1920" data-height="1080"',
        'data-composition-id="promo-portrait" data-start="0" data-duration="24" data-fps="30" data-width="1080" data-height="1920"')
s = sub(s, "window.__timelines.promo = tl;", "window.__timelines['promo-portrait'] = tl;")

PORTRAIT = """
<style>
  /* ---------- portrait layout: words at the top, the picture below ---------- */
  #root { width: 1080px; height: 1920px; }
  .logo { left: 80px; top: 90px; font-size: 44px; }
  .words { left: 80px; right: 80px; top: 250px; transform: none; width: auto !important; }
  .words h2 { font-size: 92px; }
  .words p { font-size: 46px; margin-top: 28px; }

  /* 1: hero, photo filling the frame, white fading down from the top behind the words */
  #s1 .bg { background-position: 72% center; transform-origin: 70% 70%; }
  #s1 .fade { background: linear-gradient(180deg, #fff 0%, rgba(255,255,255,.96) 36%, rgba(255,255,255,.7) 50%, rgba(255,255,255,0) 68%); }
  #s1 .words { top: 300px; }
  #s1 h1 { font-size: 122px; }

  /* 2: the poster and the phone under the words */
  /* `scale` is separate from the transform GSAP animates, so both apply */
  #s2 > .poster { left: 240px; top: 760px; scale: 1.2; transform-origin: top center; }
  .phone { left: 320px; top: 720px; scale: 1.2; transform-origin: top center; }

  /* 3: the card under the words, the toast below it */
  #s3 .words { top: 230px; }
  #s3 .ipass { left: 130px; top: 745px; width: 820px; font-size: 37px; border-radius: 40px; }
  .toast { left: 50%; top: 1745px; font-size: 36px; transform: translateX(-50%); white-space: nowrap; }
  .burst { left: 540px; top: 1195px; }
  .ready { left: 540px; top: 675px; font-size: 46px; }

  /* 4: four businesses in a 2 x 2 grid */
  #s5 h2 { top: 170px; font-size: 86px; padding: 0 80px; }
  .tiles { left: 80px; right: 80px; top: 470px; grid-template-columns: 1fr 1fr; gap: 40px 36px; }
  .tile .pic { height: 500px; }

  /* 5: end card */
  #s6 > div { padding: 0 80px; }
  #s6 h2 { font-size: 104px; }
  #s6 .cta { font-size: 42px; }
</style>
</head>"""
s = sub(s, '</style>\n</head>', '</style>' + PORTRAIT)
# The toast is centred with translateX(-50%), so its slide-in moves with xPercent instead of x.
s = sub(s, "tl.fromTo('#s3 .toast', { opacity: 0, x: 40, scale: .9 }, { opacity: 1, x: 0, scale: 1,",
        "tl.fromTo('#s3 .toast', { opacity: 0, xPercent: -50, y: 30, scale: .9 }, { opacity: 1, xPercent: -50, y: 0, scale: 1,")
open('portrait.html', 'w', encoding='utf-8', newline='\n').write(s)
print('wrote portrait.html')
