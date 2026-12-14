// Preserve the original discovery rule: untagged posts count too.
export function initials(text) {
  if (typeof text !== 'string' || !/[\r\n]/.test(text)) return ''
  const letters = []
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (!/^[a-z]/i.test(line)) return ''
    letters.push(line[0].toLowerCase())
  }
  return letters.length >= 4 ? letters.join('') : ''
}
