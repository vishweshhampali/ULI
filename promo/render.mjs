// Renders the promo with the FFmpeg that npm installed in this folder.
//   node render.mjs            → renders/comeagain-promo.mp4 (1920x1080)
//   node render.mjs portrait   → renders/comeagain-promo-portrait.mp4 (1080x1920)
// Any other arguments go to `hyperframes render`, e.g. node render.mjs portrait --quality draft
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const env = {
  ...process.env,
  HYPERFRAMES_FFMPEG_PATH: here('./node_modules/ffmpeg-static/ffmpeg.exe'.replace('.exe', process.platform === 'win32' ? '.exe' : '')),
  HYPERFRAMES_FFPROBE_PATH: here(`./node_modules/ffprobe-static/bin/${process.platform}/${process.arch}/ffprobe${process.platform === 'win32' ? '.exe' : ''}`),
};
let rest = process.argv.slice(2);
const portrait = rest[0] === 'portrait';
if (portrait) rest = rest.slice(1);
const target = portrait
  ? ['--composition', 'portrait.html', '--output', 'renders/comeagain-promo-portrait.mp4']
  : ['--output', 'renders/comeagain-promo.mp4'];
const quality = rest.includes('--quality') || rest.includes('-q') ? [] : ['--quality', 'high'];
const r = spawnSync('npx', ['hyperframes', 'render', ...target, ...quality, ...rest], { stdio: 'inherit', env, shell: true, cwd: here('./') });
process.exit(r.status ?? 1);
