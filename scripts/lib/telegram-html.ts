import assert from 'node:assert/strict';

/** Every "<" must open a tag Telegram supports, and every tag must be closed, or Telegram rejects the message. */
export function assertValidTelegramHtml(html: string) {
  const stack: string[] = [];
  for (const m of html.matchAll(/<(\/?)([a-z-]*)[^>]*>|<|>/g)) {
    if (m[0] === '<' || m[0] === '>') assert.fail(`bare "${m[0]}" at ${m.index}: ${html.slice(Math.max(0, m.index! - 20), m.index! + 20)}`);
    const [, closing, tag] = m;
    assert.ok(['b', 'i', 'code', 'a', 'tg-spoiler'].includes(tag), `unsupported tag <${tag}>`);
    if (closing) assert.equal(stack.pop(), tag, `</${tag}> closes the wrong tag`);
    else stack.push(tag);
  }
  assert.equal(stack.length, 0, `unclosed tags: ${stack.join(', ')}`);
}
