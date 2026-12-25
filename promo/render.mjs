// Renders the promo to renders/comeagain-promo.mp4 with the FFmpeg that npm installed in this folder.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const env = {
  ...process.env,
  HYPERFRAMES_FFMPEG_PATH: here('./node_modules/ffmpeg-static/ffmpeg.exe'.replace('.exe', process.platform === 'win32' ? '.exe' : '')),
  HYPERFRAMES_FFPROBE_PATH: here(`./node_modules/ffprobe-static/bin/${process.platform}/${process.arch}/ffprobe${process.platform === 'win32' ? '.exe' : ''}`),
};
const args = ['hyperframes', 'render', '--output', 'renders/comeagain-promo.mp4', '--quality', 'high', ...process.argv.slice(2)];
const r = spawnSync('npx', args, { stdio: 'inherit', env, shell: true, cwd: here('./') });
process.exit(r.status ?? 1);
