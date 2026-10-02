// Haptic feedback, built for the installed iPhone web app.
//
// iOS Safari has never implemented navigator.vibrate. The one haptic WebKit
// gives a page is the system tick an <input type="checkbox" switch> plays when
// it toggles (iOS 18+). Since iOS 26.5 it plays only when the toggle comes
// from a real tap landing on a <label> for that switch. Script can't fire it:
// label.click() forwards an untrusted click, and untrusted clicks are silent.
//
// So taps get their haptic from <Haptic /> (components/Haptic.jsx), an
// invisible label stretched over the tappable element. The finger does the
// work there, and on an iPhone no code runs at all.
//
// What's left for script:
//   - Android: navigator.vibrate with real durations, which is the only
//     place the kinds below feel different. iOS has one tick at one strength,
//     so on an iPhone every kind is the same tick.
//   - iOS 18.0–26.4: a scripted label.click() still ticks (on later 18.x
//     releases only shortly after a touch). That is the only route for
//     feedback that isn't a tap, i.e. a drag. So drags tick on those versions
//     and are silent on 26.5+, where nothing short of a tap can tick.

export const PATTERNS = {
  selection: 5,           // a dragged row passing another
  light: 10,              // the default: buttons, menu items, picking a day
  heavy: 30,              // checking something off — the hard click
  warning: [20, 60, 20],  // deleting something
}

const canVibrate = () =>
  typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function'

/** Android: vibrate for `kind`. Elsewhere a no-op — on an iPhone the tap on
 *  <Haptic /> has already ticked by itself. */
export function buzz(kind = 'light') {
  if (!canVibrate()) return
  // Chrome refuses (and logs a warning about) a vibrate before the page has
  // ever been tapped.
  if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return
  try { navigator.vibrate(PATTERNS[kind] ?? PATTERNS.light) } catch { /* unsupported */ }
}

// One hidden label + switch, made on first use and kept, for scriptTick.
let tickLabel = null

// iOS 18.0–26.4 only (see above); on 26.5+ the click below toggles the switch
// silently and nothing else happens.
function scriptTick() {
  if (typeof document === 'undefined') return
  // A mouse means a desktop browser, which has nothing to tick.
  if (typeof matchMedia !== 'function' || !matchMedia('(pointer: coarse)').matches) return
  if (!tickLabel) {
    tickLabel = document.createElement('label')
    tickLabel.setAttribute('aria-hidden', 'true')
    tickLabel.style.display = 'none'
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.setAttribute('switch', '')
    tickLabel.appendChild(input)
    // Both clicks (the label's and the one it forwards to the switch) would
    // otherwise reach document, where the menus' outside-click handlers
    // would take them for a tap somewhere else and close.
    tickLabel.addEventListener('click', (e) => e.stopPropagation())
    document.body.appendChild(tickLabel)
  }
  tickLabel.click()
}

/** Haptic for something that isn't a tap (a drag). Taps use <Haptic />. */
export function haptic(kind = 'light') {
  if (canVibrate()) buzz(kind)
  else scriptTick()
}

/**
 * haptic(), capped at `hz` ticks a second. A tick that comes too soon is held
 * and played when the gap is up rather than dropped, so a burst still ends in
 * a tick. While one is held, later ones only replace its kind.
 */
export function throttledHaptic(hz) {
  // Rounded up: setTimeout truncates, and 333 ms would be just over 3 Hz.
  const gap = Math.ceil(1000 / hz)
  let last = -Infinity
  let held = null
  let timer = null
  return (kind = 'light') => {
    const wait = last + gap - Date.now()
    if (wait <= 0) {
      last = Date.now()
      haptic(kind)
      return
    }
    held = kind
    timer ??= setTimeout(() => {
      timer = null
      last = Date.now()
      haptic(held)
    }, wait)
  }
}
