// Host -> request-only downloader. Service workers can't import() on demand, so these are listed statically.
import { grab as hypeddit } from './hypeddit.js';

export const grabbers = {
  'hypeddit.com': hypeddit,
};
