import { Lexer, type Token } from 'marked';
import type { Palette } from './color.ts';

function paint(text: string, style: string): string {
  return text && style ? `\x1b[${style}m${text}\x1b[0m` : text;
}

function inline(tokens: Token[], palette: Palette, styles: string[]): string {
  return tokens.map(token => {
    switch (token.type) {
      case 'strong': return inline(token.tokens ?? [], palette, [...styles, '1']);
      case 'em': return inline(token.tokens ?? [], palette, [...styles, '3']);
      case 'del': return inline(token.tokens ?? [], palette, [...styles, '9']);
      case 'link': {
        const label = inline(token.tokens ?? [], palette, [...styles, '4', palette.accent]);
        return token.href && token.href !== token.text ? label + paint(` (${token.href})`, palette.reasoning) : label;
      }
      case 'codespan': return paint(token.text, [...styles, palette.codeKeyword].join(';'));
      case 'escape': return paint(token.text, styles.join(';'));
      default: return paint(token.raw, styles.join(';'));
    }
  }).join('');
}

/** Parse before soft wrapping so delimiters and graphemes use independent coordinates. */
export function answerMarkdown(line: string, palette: Palette): string {
  if (/^( {4}|\t)/.test(line)) return line;
  const quote = /^( {0,3})> ?(.*)$/.exec(line);
  if (quote) return quote[1] + paint('│ ', palette.reasoning) + inline(Lexer.lexInline(quote[2]), palette, [palette.reasoning]);
  const task = /^( {0,3})[-+*] \[([ xX])\](?:\s+|$)(.*)$/.exec(line);
  if (task) return task[1] + paint(task[2] === ' ' ? '☐ ' : '☑ ', palette.accent) + inline(Lexer.lexInline(task[3]), palette, []);
  if (/^ {0,3}(?:(?:- *){3,}|(?:\* *){3,}|(?:_ *){3,})$/.test(line)) return paint('────────', palette.reasoning);
  const heading = /^ {0,3}(#{1,6})(?:\s+|$)/.exec(line);
  if (heading) {
    const title = line.slice(heading[0].length).replace(/\s+#+\s*$/, '');
    const styles = heading[1] === '#' ? [palette.heading, palette.accent] : [palette.heading];
    return inline(Lexer.lexInline(title), palette, styles);
  }
  const item = /^( {0,3})([-+*]|\d{1,9}[.)]) (?=\S)/.exec(line);
  if (item) {
    const marker = /^\d/.test(item[2]) ? item[2] : '•';
    return item[1] + paint(marker + ' ', palette.accent) + inline(Lexer.lexInline(line.slice(item[0].length)), palette, []);
  }
  return inline(Lexer.lexInline(line), palette, []);
}
