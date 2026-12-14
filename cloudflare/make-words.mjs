// The runtime reads a compiled vocabulary rather than importing Node's fs.
import { readFile, writeFile } from 'node:fs/promises'
import nspell from 'nspell'
import en from 'dictionary-en'

const spell = nspell(Buffer.from(en.aff), Buffer.from(en.dic))
// dictionary-en 4's compound rules are numeric ordinals, not letter-only words.
const words = Object.keys(spell.data).filter(s => /^[a-z]{4,}$/.test(s) && spell.correct(s)).sort()
if (!words.includes('wind') || words.includes('xxzy')) throw new Error('Invalid dictionary')
const license = await readFile(new URL('./license', import.meta.resolve('dictionary-en')), 'utf8')
await writeFile(new URL('words.generated.json', import.meta.url), JSON.stringify({ words: words.join('\n'), license }))
console.log('Compiled %d dictionary entries', words.length)
