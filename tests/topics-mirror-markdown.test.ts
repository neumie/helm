// The vault mirror keeps topic Markdown as written and defuses only what would run, load, hide or
// leave the note in Obsidian (src/topics/mirror-markdown.ts).
import assert from 'node:assert/strict'
import test from 'node:test'
import { vaultMarkdown } from '../src/topics/mirror-markdown.js'

const ZWSP = '​'

test('ordinary Markdown passes through unchanged', () => {
	const text = [
		'Návrh dispečera (9. 12.):',
		'',
		'**CO JE TÉMA:** práce na víc dní, _často_ víc agentů.',
		'',
		'## Zdroje',
		'- ClientCare úkoly – návrh, když odhad ≥ 8 h',
		'  - vnořená odrážka',
		'1. první',
		'2. druhý',
		'',
		'> citace',
		'',
		'| A | B |',
		'| - | - |',
		'| 1 | 2 |',
		'',
		'Viz [spec](https://github.com/a/b/pull/1), <https://x.cz>, [poznámka](projects/helm/helm.md), [[Helm]].',
		'Kód `Array<string>` a `pnpm i`; mail [Tomáš](mailto:tomas@abra.cz).',
		'',
		'```ts',
		'const a = 1 < 2',
		'```',
	].join('\n')
	const expected = text.replace('```ts', '```')
	assert.equal(vaultMarkdown(text), expected)
})

test('HTML, embeds, images, comments and math blocks are defused', () => {
	assert.equal(vaultMarkdown('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)>')
	assert.equal(vaultMarkdown('a <!-- skryté --> b'), 'a &lt;!-- skryté --> b')
	assert.equal(vaultMarkdown('<% tp.system.prompt() %>'), '&lt;% tp.system.prompt() %>')
	assert.equal(vaultMarkdown('<javascript:alert(1)>'), '&lt;javascript:alert(1)>')
	assert.equal(
		vaultMarkdown('![[Secret note]] a ![x](https://tracker.example/p.png)'),
		'!\\[[Secret note]] a !\\[x](https://tracker.example/p.png)',
	)
	assert.equal(vaultMarkdown('%% hidden %%'), '\\%\\% hidden \\%\\%')
	assert.equal(vaultMarkdown('$$\nx\n$$'), '\\$\\$\nx\n\\$\\$')
	// An escaped character stays escaped (and is not read twice).
	assert.equal(vaultMarkdown('a \\<b> \\![x]'), 'a \\<b> \\![x]')
})

test('links leave the note only as http(s) or mailto', () => {
	for (const unsafe of [
		'[x](obsidian://advanced-uri?commandid=editor:delete)',
		'[x](javascript:alert(1))',
		'[x](java&#115;cript:alert(1))',
		'[x](java\\script:alert(1))',
		'[x](javascript%3Aalert(1))',
		'[x]( <javascript:alert(1)>)',
		'[x](file:///etc/passwd)',
	])
		assert.ok(vaultMarkdown(unsafe).startsWith('[x]\\('), unsafe)
	// A destination on the next line (CommonMark allows one line ending before it) is not checked here.
	assert.equal(vaultMarkdown('[x](\njavascript:alert(1))'), '[x]\\(\njavascript:alert(1))')
	assert.equal(vaultMarkdown('[x]( \n<obsidian://open>)'), '[x]\\( \n&lt;obsidian://open>)')
	assert.equal(vaultMarkdown('[x]: javascript:alert(1)'), '[x\\]: javascript:alert(1)')
	assert.equal(vaultMarkdown('[x]:\n  obsidian://open'), '[x\\]:\n  obsidian://open')
	assert.equal(vaultMarkdown('[x]: https://ok.example'), '[x]: https://ok.example')
	assert.equal(vaultMarkdown('[x](https://ok.example) [y](./a%20b.md)'), '[x](https://ok.example) [y](./a%20b.md)')
})

test('code keeps its text, not its plugin', () => {
	// Fences lose their info string wherever they sit: top level, a list item, a quote or a callout.
	assert.equal(vaultMarkdown('```dataviewjs\ndv.el("b", 1)\n```'), '```\ndv.el("b", 1)\n```')
	assert.equal(vaultMarkdown('~~~button\nx\n~~~'), '~~~\nx\n~~~')
	assert.equal(vaultMarkdown('- a\n\n    ```dataviewjs\n    x\n    ```'), '- a\n\n    ```\n    x\n    ```')
	assert.equal(vaultMarkdown('- ```dataviewjs'), '- ```')
	assert.equal(vaultMarkdown('> [!note]\n> ```dataviewjs\n> x\n> ```'), '> [!note]\n> ```\n> x\n> ```')
	// Dataview inline queries (`= …`) and inline JavaScript (`$= …`).
	assert.equal(vaultMarkdown('a `= this.file.name` b'), `a \`${ZWSP}= this.file.name\` b`)
	assert.equal(vaultMarkdown('`$= dv.el("b", 1)`'), `\`${ZWSP}$= dv.el("b", 1)\``)
	assert.equal(vaultMarkdown('`` = x ``'), `\`\`${ZWSP} = x \`\``)
	assert.equal(vaultMarkdown('`` `= x` ``'), '`` `= x` ``')
	// HTML inside code stays code.
	assert.equal(vaultMarkdown('```\n<b>bold?</b>\n```'), '```\n<b>bold?</b>\n```')
	// Tabs before or inside containers read as columns: the info string goes all the same.
	assert.equal(vaultMarkdown('- a\n\t```dataviewjs\n\tx\n\t```'), '- a\n    ```\n    x\n    ```')
	assert.equal(vaultMarkdown('-\t```dataviewjs'), '-   ```')
	assert.equal(vaultMarkdown('>\t```dataviewjs\n> x'), '>   \u200B```dataviewjs\n> x')
	// Whatever the scanner took for code, a fence-shaped line with an info string is inert: it can
	// neither open a plugin block nor close the code around it (the text after it stays code).
	assert.equal(vaultMarkdown('```\n  ```dataviewjs\n<b>x</b>\n```'), '```\n  \u200B```dataviewjs\n<b>x</b>\n```')
	assert.equal(vaultMarkdown('~~~\n> ```js\n~~~'), '~~~\n> \u200B```js\n~~~')
	// An unclosed fence is closed, so it cannot swallow the rest of the note.
	assert.equal(vaultMarkdown('```\nopen'), '```\nopen\n```')
	assert.equal(vaultMarkdown('  ```\n  code'), '  ```\n  code\n  ```')
})

test('where Obsidian could read code differently, nothing is trusted as code', () => {
	// A list item's fence ends with the item: the next unindented line is HTML in Obsidian.
	assert.equal(
		vaultMarkdown('- item\n  ```\n<img src=x onerror=alert(1)>'),
		'- item\n  ```\n  ```\n&lt;img src=x onerror=alert(1)>',
	)
	// An unmatched backtick may close on a later line of its paragraph: that line's spans are not code.
	assert.equal(vaultMarkdown('a ` b\nc ` <img> `'), 'a ` b\nc ` &lt;img> `')
	assert.equal(vaultMarkdown('a ` b\n`= x`'), `a \` b\n\`${ZWSP}= x\``)
	// A blank line ends the paragraph.
	assert.equal(vaultMarkdown('a ` b\n\n`<x>`'), 'a ` b\n\n`<x>`')
	// A list item's lead is inline: its first line never opens a fence.
	assert.equal(vaultMarkdown('```\n<img>', { inline: true }), '```\n&lt;img>')
})
