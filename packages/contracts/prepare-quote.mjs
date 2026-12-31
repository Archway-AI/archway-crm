// Compile the portal's variable web font to PDF drawing operators at build time.
// The server needs neither a font loader nor a separate copy of the font.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';

const source = new URL('../../apps/portals/src/styles/fonts/instrument-sans/files/instrument-sans-latin-wght-normal.woff2', import.meta.url);
const app = createRequire(new URL('../../apps/app/package.json', import.meta.url));

const WINANSI_EXTRA = {
  0x80: 0x20ac, // €
  0x82: 0x201a, // ‚
  0x83: 0x0192, // ƒ
  0x84: 0x201e, // „
  0x85: 0x2026, // …
  0x86: 0x2020, // †
  0x87: 0x2021, // ‡
  0x88: 0x02c6, // ˆ
  0x89: 0x2030, // ‰
  0x8a: 0x0160, // Š
  0x8b: 0x2039, // ‹
  0x8c: 0x0152, // Œ
  0x8e: 0x017d, // Ž
  0x91: 0x2018, // ‘
  0x92: 0x2019, // ’
  0x93: 0x201c, // “
  0x94: 0x201d, // ”
  0x95: 0x2022, // •
  0x96: 0x2013, // –
  0x97: 0x2014, // —
  0x98: 0x02dc, // ˜
  0x99: 0x2122, // ™
  0x9a: 0x0161, // š
  0x9b: 0x203a, // ›
  0x9c: 0x0153, // œ
  0x9e: 0x017e, // ž
  0x9f: 0x0178, // Ÿ
};

function winAnsiEntries() {
  const entries = [];
  for (let code = 0x20; code <= 0x7e; code += 1) {
    entries.push([code, code]);
  }
  for (const [codeStr, cp] of Object.entries(WINANSI_EXTRA)) {
    entries.push([Number(codeStr), cp]);
  }
  for (let code = 0xa0; code <= 0xff; code += 1) {
    entries.push([code, code]);
  }
  return entries;
}

function outline(commands) {
  let x = 0, y = 0;
  const control = (a, b) => Math.round((a + 2 * b) / 3);
  return commands.map(({ command, args }) => {
    if (command === 'closePath') return 'h';
    const [a, b, c, d] = args;
    if (command === 'quadraticCurveTo') {
      const curve = [control(x,a), control(y,b), control(c,a), control(d,b), c, d];
      x = c;
      y = d;
      return curve.join(' ') + ' c';
    }
    x = a;
    y = b;
    return a + ' ' + b + (command === 'moveTo' ? ' m' : ' l');
  }).join(' ');
}

function face(weight) {
  const decode = app('next/dist/compiled/@next/font/dist/fontkit').default;
  const font = decode(readFileSync(source));
  // Fontkit's getVariation expects an uncompressed sfnt. Apply gvar directly
  // to the decoded WOFF2 points, once per component (including shared dots).
  const entries = winAnsiEntries();
  const resolved = entries
    .map(([code, unicode]) => ({ code, unicode, glyph: font.glyphForCodePoint(unicode) }))
    .filter(({ code, glyph }) => code === 0x20 || glyph.id > 0);
  const instance = Object.create(font);
  instance.variationCoords = [weight];
  const prototype = Object.getPrototypeOf(Object.getPrototypeOf(font));
  const variations = Reflect.get(prototype, '_variationProcessor', instance);
  const seen = new Set();
  function adjust(glyph) {
    if (seen.has(glyph.id)) return;
    seen.add(glyph.id);
    const shape = glyph._decode();
    if (shape?.components) {
      for (const part of shape.components) adjust(font.getGlyph(part.glyphID));
    } else if (shape?.points?.length) {
      const phantom = glyph._getPhantomPoints({xMin:0, yMax:font.ascent});
      variations.transformPoints(glyph.id, shape.points.concat(phantom));
    }
  }
  resolved.forEach(({ glyph }) => adjust(glyph));
  return Object.fromEntries(resolved.map(({ code, unicode, glyph }) => {
    const width = Math.round(glyph.advanceWidth + variations.getAdvanceAdjustment(glyph.id, font.HVAR));
    return [code, { width, path: outline(glyph._getPath().commands), unicode }];
  }));
}

// Filtered worker builds can omit both applications.
const faces = existsSync(source) && existsSync(new URL('../../apps/app/node_modules/next', import.meta.url))
  ? [face(400), face(600)] : [];
mkdirSync(new URL('./dist/', import.meta.url), {recursive:true});
writeFileSync(new URL('./dist/quote-glyphs.js', import.meta.url), 'export default ' + JSON.stringify(faces) + ';\n');
