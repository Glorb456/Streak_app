// Works around iOS 26 laying out an installed home-screen app on a viewport a
// status bar shorter than the screen.
//
// Seen on a Dynamic Island iPhone (standalone, viewport-fit=cover, translucent
// status bar): the page starts at the top of the screen but the initial
// containing block ends 59pt short of the bottom. That 59pt is exactly the
// status bar. Everything sized to the viewport stops there, in CSS and in JS:
// 100vh, 100dvh, position:fixed with inset:0, innerHeight and clientHeight.
// The page background shows through as a strip under the dock. CSS has no
// value that reaches past it, so this measures the shortfall against the
// screen itself and hands it to CSS as --vp-deficit. styles.css extends .app
// and the full-screen overlays by that much, and moves the dock panels' bottom
// edge to match.
//
// Gated on navigator.standalone, which only iOS Safari defines. In a Safari
// tab the viewport is legitimately shorter than the screen (the browser's own
// toolbars), and on Android an installed app's screen.height includes system
// bars the page can't draw under. Anywhere else, or on an iOS version without
// the bug, the deficit is 0 and nothing changes.

// Larger than any status bar plus inset. Anything bigger means the
// measurement is wrong, e.g. mid-rotation, and is ignored.
const MAX_DEFICIT = 120

/** Pure: px the layout viewport falls short of the screen, or 0. iOS reports
 *  screen.width/height in portrait whatever the orientation, so the long
 *  side is the screen height in portrait and the short side in landscape. */
export function viewportDeficit({ standalone, innerWidth, innerHeight, screenWidth, screenHeight, clientHeight }) {
  if (!standalone || !clientHeight) return 0
  const long = Math.max(screenWidth, screenHeight)
  const short = Math.min(screenWidth, screenHeight)
  const full = innerHeight >= innerWidth ? long : short
  const deficit = Math.round(full - clientHeight)
  return deficit > 0 && deficit <= MAX_DEFICIT ? deficit : 0
}

export function installViewportFix() {
  if (window.navigator.standalone !== true) return
  const apply = () => {
    const d = viewportDeficit({
      standalone: true,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      screenWidth: window.screen.width,
      screenHeight: window.screen.height,
      clientHeight: document.documentElement.clientHeight,
    })
    document.documentElement.style.setProperty('--vp-deficit', `${d}px`)
  }
  apply()
  window.addEventListener('resize', apply)
  window.addEventListener('orientationchange', () => setTimeout(apply, 250))
}
