// Fonts of the installer page: Jura (titles), Work Sans (text), Geist Mono (data), as in the TOLTEK charter. SIL Open Font License 1.1
// (texts in ./fonts/OFL-*.txt), Latin subsets in woff2, served by the module itself: the page loads nothing from another site (strict CSP).
import {readFileSync} from 'node:fs';

const file = name => readFileSync(new URL('./fonts/' + name, import.meta.url));
/** URL path -> bytes. Read once at start. */
export const FONTS = {
  '/fonts/jura-300.woff2': file('Jura-Light.woff2'),
  '/fonts/jura-500.woff2': file('Jura-Medium.woff2'),
  '/fonts/worksans-400.woff2': file('WorkSans-Regular.woff2'),
  '/fonts/worksans-600.woff2': file('WorkSans-SemiBold.woff2'),
  '/fonts/geistmono.woff2': file('GeistMono.woff2')
};
