import { writeFileSync } from 'node:fs';

/** @returns {import('astro').AstroIntegration} */
export function seminarBuildClock() {
  let buildNow = '';
  return {
    name: 'seminar-build-clock',
    hooks: {
      'astro:build:start': () => {
        const clock = new Date(process.env.SEMINAR_BUILD_NOW || Date.now());
        if (!Number.isFinite(clock.getTime())) throw new Error('Invalid SEMINAR_BUILD_NOW');
        buildNow = clock.toISOString();
        process.env.SEMINAR_BUILD_NOW = buildNow;
      },
      'astro:build:done': ({ dir }) => {
        writeFileSync(new URL('.ikpk-seminar-build-clock', dir), `${buildNow}\n`);
      },
    },
  };
}
