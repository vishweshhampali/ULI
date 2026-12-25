# Comeagain promo video

A 24-second promo (1920x1080, 30 fps) made with [HyperFrames](https://github.com/heygen-com/hyperframes) (Apache 2.0):
plain HTML and GSAP, rendered to MP4 in headless Chrome. The card, stamp strips, QR and photos are copied from `web/`,
so the video matches the real product.

    npm install          # allow the install scripts of ffmpeg-static and esbuild when npm asks
    npm run assets       # copy the site's photos, stamp strips and QR into ./assets
    npm run preview      # live preview in the browser
    npm run render       # renders/comeagain-promo.mp4

Scenes: hero (café photo) → the phone scans the poster and the card lands in the wallet → stamped by scan or code in any browser
(5 → 8 stamps) → reward ready → any local business → end card.
Edit `index.html`; timings are the `data-start` / `data-duration` attributes and the GSAP timeline at the bottom.
No music yet: add an `<audio>` element with a track you have the rights to.

Photos (Unsplash licence): café counter by Nafinia Putra; in `photos/`: barber by Salah Regouane, bakery by Yuliia Martsynkevych,
hair salon by Lindsay Cash, florist by Ellicia.
