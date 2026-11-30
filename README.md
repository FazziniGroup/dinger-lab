# ⚾️ Dinger Lab

A HitTrax-style **tee & live-swing launch monitor** that runs entirely in your
iPhone's browser. Put the phone on a tripod facing the tee, swing, and Dinger Lab
listens for the **crack of the bat**, grades the contact, and flies the ball into
your favorite MLB park with real projectile physics.

Built for practicing with the kids — compete on distance, exit velo, and homers. 🪓

## How it works

- **Camera** gives a live mirror so hitters frame up on the tee.
- **Microphone** detects the sharp transient of bat-on-ball contact; the loudness
  of that crack becomes the contact-quality signal.
- Each player's **profile** (age / size / power ceiling) sets their exit-velo range.
- A **physics engine** (aerodynamic drag + Magnus lift) flies the ball — calibrated
  so 100 mph at 28° carries ~410 ft, just like Statcast.
- Ball lands in your chosen **ballpark** (Truist Park is the default 🪓) and calls
  home runs off that park's real wall distances & heights (Green Monster, short
  porches, Coors thin air, etc.).

> **Honest note:** a phone can't physically measure true exit velocity like
> HitTrax's stereo cameras. Dinger Lab *estimates* it from contact quality + player
> profile, then simulates a realistic flight. It feels like HitTrax and it's a blast
> to compete on — but the numbers are a smart simulation, not a radar reading.

## Run it locally (test on your iPhone over Wi-Fi)

```bash
cd ~/dinger-lab
python3 -m http.server 8000
```

Then on your iPhone (same Wi-Fi) open: `http://<your-mac-ip>:8000`

> Camera + mic need a **secure context**. `localhost` works, but a raw LAN IP over
> http may block the camera in Safari. For full camera/mic on your phone, deploy to
> HTTPS (GitHub Pages below) — the on-screen **SWING** button works everywhere in
> the meantime.

## Deploy (GitHub Pages — HTTPS, like the MLB runner game)

```bash
cd ~/dinger-lab
git init && git add -A && git commit -m "Dinger Lab v1"
gh repo create fazzinigroup/dinger-lab --public --source=. --push
# then enable Pages: Settings → Pages → Deploy from branch → main / root
```

Live at `https://fazzinigroup.github.io/dinger-lab/` — add to Home Screen for a
full-screen app.

## Files

| File | Purpose |
|------|---------|
| `index.html` | Screens, HUD, scoreboard |
| `css/styles.css` | All styling |
| `js/ballparks.js` | Park dimensions + fence interpolation |
| `js/physics.js` | Ball-flight simulation (drag + lift) |
| `js/detector.js` | Camera + mic "swing sensor" |
| `js/app.js` | Players, scoring, stadium renderer, game loop |

## Tuning knobs

- **Power ceiling** per player (in the Add Player form) — raise it for big hitters.
- Exit-velo-by-age defaults live in `defaultEVForAge()` in `js/app.js`.
- Drag/lift calibration: `Cd` / `Cl` in `js/physics.js`.
- Add parks or tweak dimensions in `js/ballparks.js`.
