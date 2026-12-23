import { describe, expect, it } from 'vitest';
import { maskContacts } from '../../src/modules/deal-room/text.js';

describe('[FR-9.6][R10] contact details in chat', () => {
  it.each([
    ['0803 123 4541', '08•• ••• ••41'], ['08031234541', '08•• ••• ••41'], ['0.8.0.3.1.2.3.4.5.4.1', '08•• ••• ••41'], ['0-8-0-3 123-45-41', '08•• ••• ••41'],
    ['+234 803 123 4541', '08•• ••• ••41'], ['O8O3 123 4541', '08•• ••• ••41'], ['zero eight zero three one two three four five four one', '08•• ••• ••41'],
    ['zero eight zero three one two three double four four one', '08•• ••• ••41'], ['０８０３１２３４５４１', '08•• ••• ••41'], ['0123454541', '••••••••41'],
  ])('hides %s', (typed, shown) => expect(maskContacts(`Call me on ${typed} please`)).toEqual({ text: `Call me on ${shown} please`, masked: true }));

  it.each(['₦2,400,000 on 2026-12-20', 'I can pay 2,400,000 or 2,300,000 a year', 'Meet at 14:30 on 20/12/2026', 'Two bedrooms, three baths, one kitchen', 'House 14, flat 3, floor 2'])('leaves "%s" as it is', (text) => expect(maskContacts(text)).toEqual({ text, masked: false }));
});
