// How tall the phone's task list should be so that, when it overflows, the
// cut falls through the middle of a row.
//
// The list fills whatever height the screen leaves it, so where that edge
// lands among the rows is luck. Cut close to a row boundary, the list reads as
// complete: either the last row looks whole (it is missing only a sliver), or
// the next one shows as a hairline nobody notices. Either way a full list and
// a list with more below look the same. So when the visible share of the row
// at the edge is outside [min, max], the list is made shorter until the row
// that ends up at the edge shows `target` of itself — a bit over half, which
// reads plainly as cut while giving up as little height as it can (the space
// lost sits under the list). It is only ever shortened — the available height
// is a hard ceiling.
//
//   avail       px the list can have
//   rowHeights  each row's height, in order
//
// Returns the height to give the list, or null to let it fill `avail` (it
// doesn't overflow, or the cut already lands well).
export function peekHeight(avail, rowHeights, { min = 0.3, max = 0.7, target = 0.6 } = {}) {
  if (!(avail > 0) || !rowHeights.length) return null
  const total = rowHeights.reduce((a, h) => a + h, 0)
  if (total <= avail) return null

  // `top` is where row i starts; row i is the one the edge cuts through.
  let top = 0
  let i = 0
  while (i < rowHeights.length && top + rowHeights[i] <= avail) {
    top += rowHeights[i]
    i += 1
  }
  const h = rowHeights[i]
  const shown = (avail - top) / h
  if (shown >= min && shown <= max) return null

  if (shown > max) {
    // Nearly whole: cut further up the same row.
    return Math.floor(top + h * target)
  }
  // A sliver: cut through the row above instead. With no row above (the
  // first row is taller than the list) there is nothing better to offer.
  if (i === 0) return null
  return Math.floor(top - rowHeights[i - 1] * (1 - target))
}
