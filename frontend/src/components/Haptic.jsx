import React from 'react'
import { buzz } from '../haptics.js'

// The invisible tap target that makes an element tick on an iPhone. haptics.js
// explains why this has to be a real <label> under the finger rather than a
// function call.
//
// Render it inside the element whose tap should be felt; styles.css stretches
// it over that element's box and makes the box a containing block. A tap then
// lands on the label, and:
//   - the click bubbles on to the host as before, so the host's own onClick
//     runs unchanged — except that e.target is now this label, not the host;
//   - the label then forwards a second click to its hidden switch, which is
//     what plays the iOS tick. That click is stopped at the switch, or every
//     host would see each tap twice.
//
// Placement:
//   - in a button: the last child, so it covers everything the button draws;
//   - in a container whose children include buttons (a task row, a day cell):
//     the first child, with those buttons positioned (styles.css) so they
//     stack back above it and keep their own taps and their own ticks.
//
// `kind` only changes anything on Android (see PATTERNS in haptics.js).
export default function Haptic({ kind = 'light' }) {
  return (
    <label className="haptic" aria-hidden="true" onClick={() => buzz(kind)}>
      <input type="checkbox" switch="" onClick={(e) => e.stopPropagation()} />
    </label>
  )
}
