import { describe, expect, it } from 'vitest';
import { bindLastWords } from './text';

describe('bindLastWords', () => {
  it('joins the last two words with a non-breaking space and changes nothing else', () => {
    const out = bindLastWords("Six projects, one thread: helping customers see what's in it for them.");
    expect(out).toBe("Six projects, one thread: helping customers see what's in it for\u00A0them.");
    expect(out.replace(/\u00a0/g, ' ')).toBe("Six projects, one thread: helping customers see what's in it for them.");
  });
  it('leaves a single word or an empty string alone', () => {
    expect(bindLastWords('Hello')).toBe('Hello');
    expect(bindLastWords('')).toBe('');
  });
});
