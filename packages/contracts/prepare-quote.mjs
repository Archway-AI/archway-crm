// Compile the portal's variable web font to PDF drawing operators at build time.
// The server needs neither a font loader nor a separate copy of the font.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';

const source = new URL('../../apps/portals/src/styles/fonts/instrument-sans/files/instrument-sans-latin-wght-normal.woff2', import.meta.url);
const app = createRequire(new URL('../../apps/app/package.json', import.meta.url));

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
  const codes = [...Array.from({length:95}, (_,i) => i + 32), 183];
  const glyphs = codes.map(code => font.glyphForCodePoint(code));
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
  glyphs.forEach(adjust);
  return Object.fromEntries(glyphs.map((glyph, i) => {
    const width = Math.round(glyph.advanceWidth + variations.getAdvanceAdjustment(glyph.id, font.HVAR));
    return [codes[i], {width, path:outline(glyph._getPath().commands)}];
  }));
}

// Filtered worker builds can omit both applications.
const faces = existsSync(source) && existsSync(new URL('../../apps/app/node_modules/next', import.meta.url))
  ? [face(400), face(600)] : [];
mkdirSync(new URL('./dist/', import.meta.url), {recursive:true});
writeFileSync(new URL('./dist/quote-glyphs.js', import.meta.url), 'export default ' + JSON.stringify(faces) + ';\n');
