// Public settings for the web pages. Nothing here is secret: anyone can read these files.

// The backend is the same Cloudflare Worker that serves these pages, at /api.
// The old GitHub Pages copy (kept while printed posters still point there) calls it by its full address.
const onGithubPages = typeof location !== 'undefined' && location.hostname.endsWith('github.io');
export const API_URL = onGithubPages ? 'https://stamp-card.vishweshhampali.workers.dev/api' : '/api';

// OAuth client ID for café owner sign-in on start.html (Google Cloud console → Credentials).
export const GOOGLE_CLIENT_ID = '668862993776-97p5nm111ivmagh8q76v5qp91e8e463k.apps.googleusercontent.com';
